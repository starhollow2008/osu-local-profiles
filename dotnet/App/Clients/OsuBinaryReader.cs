using System.Text;

namespace OsuLocalProfiles.Clients;

/// <summary>Bounds-checked reads of osu!'s length-prefixed UTF-8 strings and little-endian integers.</summary>
internal sealed class OsuBinaryReader(byte[] bytes)
{
    private int offset;

    public bool Byte(out byte value)
    {
        value = 0;
        if (offset >= bytes.Length) return false;
        value = bytes[offset++];
        return true;
    }

    public bool Skip(int length)
    {
        if (length < 0 || length > bytes.Length - offset) return false;
        offset += length;
        return true;
    }

    public bool Int32(out int value)
    {
        value = 0;
        if (bytes.Length - offset < 4) return false;
        value = BitConverter.ToInt32(bytes, offset);
        offset += 4;
        return true;
    }

    public bool UInt32(out uint value)
    {
        value = 0;
        if (bytes.Length - offset < 4) return false;
        value = BitConverter.ToUInt32(bytes, offset);
        offset += 4;
        return true;
    }

    public bool UInt64(out ulong value)
    {
        value = 0;
        if (bytes.Length - offset < 8) return false;
        value = BitConverter.ToUInt64(bytes, offset);
        offset += 8;
        return true;
    }

    public bool Int64(out long value)
    {
        value = 0;
        if (bytes.Length - offset < 8) return false;
        value = BitConverter.ToInt64(bytes, offset);
        offset += 8;
        return true;
    }

    /// <summary>0x0b, a ULEB128 length and UTF-8; any other marker means no string.</summary>
    public bool String(out string? value)
    {
        value = null;
        if (offset >= bytes.Length) return false;
        if (bytes[offset++] != 0x0b) return true;
        int length = 0, shift = 0;
        while (true)
        {
            if (offset >= bytes.Length || shift > 28) return false;
            var octet = bytes[offset++];
            length |= (octet & 0x7f) << shift;
            shift += 7;
            if ((octet & 0x80) == 0) break;
        }
        if (length < 0 || length > bytes.Length - offset) return false;
        value = Encoding.UTF8.GetString(bytes, offset, length);
        offset += length;
        return true;
    }
}
